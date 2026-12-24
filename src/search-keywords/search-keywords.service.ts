import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';

const MAX_KEYWORD_LENGTH = 64;
const FLUSH_DELAY_MS = Number(process.env.SEARCH_TRACK_FLUSH_MS || 2500);
const FLUSH_BATCH_SIZE = 120;
const BUFFER_LIMIT = 1500;
const POPULAR_CACHE_MS = 60_000;

type SearchRange = 'today' | '7d' | '30d' | 'all';

interface PendingKeyword {
  count: number;
  zeroCount: number;
}

export interface PopularKeyword {
  keyword: string;
  count: number;
}

export interface RankedKeyword {
  keyword: string;
  count: number;
  zeroCount: number;
  share: number;
  lastSearchedAt: string | null;
}

@Injectable()
export class SearchKeywordsService implements OnModuleDestroy {
  private readonly logger = new Logger(SearchKeywordsService.name);
  private readonly buffer = new Map<string, PendingKeyword>();
  private flushTimer: NodeJS.Timeout | null = null;
  private flushing: Promise<void> | null = null;
  private popularCache: { expiresAt: number; value: PopularKeyword[] } | null = null;
  private closed = false;

  constructor(private readonly prisma: PrismaService) {}

  /** Lowercase, collapse whitespace and strip control/punctuation noise. */
  normalize(raw: string): string {
    return String(raw ?? '')
      .toLowerCase()
      .normalize('NFKC')
      .replace(/[^\p{L}\p{N}\s'-]+/gu, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, MAX_KEYWORD_LENGTH)
      .trim();
  }

  /**
   * Records a submitted search term in memory. No database write happens on the
   * request path — buffered counts are flushed in small batches on a timer, so
   * tracking adds practically zero latency and only one row per keyword.
   */
  track(rawKeyword: string, zeroResults = false): void {
    try {
      if (this.closed) return;
      const keyword = this.normalize(rawKeyword);
      if (keyword.length < 2 || !/[\p{L}\p{N}]/u.test(keyword)) return;
      const existing = this.buffer.get(keyword);
      if (existing) {
        existing.count += 1;
        if (zeroResults) existing.zeroCount += 1;
      } else {
        if (this.buffer.size >= BUFFER_LIMIT) return; // bounded memory under abuse
        this.buffer.set(keyword, { count: 1, zeroCount: zeroResults ? 1 : 0 });
      }
      this.scheduleFlush();
    } catch {
      // Analytics must never break a storefront search.
    }
  }

  private scheduleFlush(): void {
    if (this.flushTimer || this.flushing) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      void this.flush();
    }, FLUSH_DELAY_MS);
    this.flushTimer.unref?.();
  }

  /** Writes buffered counts to PostgreSQL in a single batched transaction. */
  async flush(): Promise<void> {
    if (this.flushing) {
      await this.flushing;
      if (this.buffer.size > 0 && !this.closed) await this.flush();
      return;
    }
    if (this.buffer.size === 0) return;

    const entries = Array.from(this.buffer.entries()).slice(0, FLUSH_BATCH_SIZE);
    for (const [keyword] of entries) this.buffer.delete(keyword);
    if (this.buffer.size > 0) this.scheduleFlush();

    const day = new Date();
    day.setUTCHours(0, 0, 0, 0);
    const dayKey = day.toISOString().slice(0, 10);

    const queries = entries.map(([keyword, stat]) =>
      this.prisma.$executeRaw(Prisma.sql`
        WITH kw AS (
          INSERT INTO "SearchKeyword"
            ("id", "keyword", "searchCount", "zeroResultCount", "lastSearchedAt", "createdAt", "updatedAt")
          VALUES
            (gen_random_uuid(), ${keyword}, ${stat.count}, ${stat.zeroCount}, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
          ON CONFLICT ("keyword") DO UPDATE SET
            "searchCount" = "SearchKeyword"."searchCount" + EXCLUDED."searchCount",
            "zeroResultCount" = "SearchKeyword"."zeroResultCount" + EXCLUDED."zeroResultCount",
            "lastSearchedAt" = CURRENT_TIMESTAMP,
            "updatedAt" = CURRENT_TIMESTAMP
          RETURNING "id"
        )
        INSERT INTO "SearchKeywordDaily" ("id", "keywordId", "day", "count", "zeroCount")
        SELECT gen_random_uuid(), kw."id", ${dayKey}::date, ${stat.count}, ${stat.zeroCount}
        FROM kw
        ON CONFLICT ("keywordId", "day") DO UPDATE SET
          "count" = "SearchKeywordDaily"."count" + EXCLUDED."count",
          "zeroCount" = "SearchKeywordDaily"."zeroCount" + EXCLUDED."zeroCount"
      `),
    );

    this.popularCache = null;
    const run = this.prisma
      .$transaction(queries)
      .then(() => undefined)
      .catch((error) => {
        const message = error instanceof Error ? error.message : String(error);
        this.logger.warn(`Search keyword batch flush failed (${entries.length} keywords): ${message}`);
      });
    this.flushing = run;
    try {
      await run;
    } finally {
      if (this.flushing === run) this.flushing = null;
    }
    if (this.buffer.size > 0 && !this.flushTimer && !this.closed) this.scheduleFlush();
  }

  async onModuleDestroy(): Promise<void> {
    this.closed = true;
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    try {
      await this.flush();
    } catch {
      // Shutdown should never hang on analytics.
    }
  }

  /** Real trending searches for the search idle state / suggestion chips. */
  async popular(limit = 6): Promise<PopularKeyword[]> {
    const take = Math.min(10, Math.max(1, Number(limit) || 6));
    const now = Date.now();
    if (!this.popularCache || this.popularCache.expiresAt <= now) {
      const rows = await this.prisma.searchKeyword.findMany({
        where: { searchCount: { gt: 0 } },
        orderBy: [{ searchCount: 'desc' }, { lastSearchedAt: 'desc' }],
        take: 40,
        select: { keyword: true, searchCount: true, zeroResultCount: true },
      });
      const value = rows
        // Prefer keywords that actually return products, so chips lead somewhere useful.
        .filter((row) => row.searchCount > row.zeroResultCount)
        .slice(0, 10)
        .map((row) => ({ keyword: row.keyword, count: row.searchCount }));
      this.popularCache = { expiresAt: now + POPULAR_CACHE_MS, value };
    }
    return this.popularCache.value.slice(0, take);
  }

  /** Admin insights: ranked keywords, totals, zero-result gaps and a daily trend. */
  async insights(rangeParam?: string, limitParam?: string) {
    await this.flush();
    const range = this.parseRange(rangeParam);
    const limit = Math.min(50, Math.max(5, Number(limitParam) || 20));
    const now = new Date();
    const today = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));

    if (range === 'all') {
      return this.allTimeInsights(limit, today);
    }
    const days = range === 'today' ? 1 : range === '7d' ? 7 : 30;
    const start = new Date(today.getTime() - (days - 1) * 86_400_000);
    return this.rangeInsights(range, days, start, today, limit);
  }

  private parseRange(value?: string): SearchRange {
    const range = String(value || '7d').toLowerCase();
    if (range === 'today' || range === '7d' || range === '30d' || range === 'all') return range;
    return '7d';
  }

  private async allTimeInsights(limit: number, today: Date) {
    const start14 = new Date(today.getTime() - 13 * 86_400_000);
    const [aggregate, topRows, zeroRows, trendRows] = await Promise.all([
      this.prisma.searchKeyword.aggregate({
        _sum: { searchCount: true, zeroResultCount: true },
        _count: { _all: true },
      }),
      this.prisma.searchKeyword.findMany({
        where: { searchCount: { gt: 0 } },
        orderBy: [{ searchCount: 'desc' }, { lastSearchedAt: 'desc' }],
        take: limit,
        select: { keyword: true, searchCount: true, zeroResultCount: true, lastSearchedAt: true },
      }),
      this.prisma.searchKeyword.findMany({
        where: { zeroResultCount: { gt: 0 } },
        orderBy: [{ zeroResultCount: 'desc' }, { searchCount: 'desc' }],
        take: 8,
        select: { keyword: true, searchCount: true, zeroResultCount: true },
      }),
      this.prisma.searchKeywordDaily.groupBy({
        by: ['day'],
        where: { day: { gte: start14 } },
        _sum: { count: true },
      }),
    ]);

    const totals = {
      searches: aggregate._sum.searchCount ?? 0,
      uniqueKeywords: aggregate._count._all ?? 0,
      zeroResultSearches: aggregate._sum.zeroResultCount ?? 0,
    };
    return {
      range: 'all' as SearchRange,
      totals,
      top: topRows.map((row, index) => this.toRanked(row, index, totals.searches)),
      zeroResult: zeroRows.map((row) => ({
        keyword: row.keyword,
        count: row.zeroResultCount,
        searches: row.searchCount,
      })),
      trend: this.buildTrend(trendRows, start14, 14),
      generatedAt: new Date().toISOString(),
    };
  }

  private async rangeInsights(range: SearchRange, days: number, start: Date, today: Date, limit: number) {
    const whereDay = { day: { gte: start } };
    const [totalsRows, uniqueRows, grouped, zeroGrouped, trendRows] = await Promise.all([
      this.prisma.searchKeywordDaily.aggregate({
        where: whereDay,
        _sum: { count: true, zeroCount: true },
      }),
      this.prisma.$queryRaw<{ count: number }[]>(Prisma.sql`
        SELECT COUNT(DISTINCT "keywordId")::int AS count
        FROM "SearchKeywordDaily"
        WHERE "day" >= ${start.toISOString().slice(0, 10)}::date
      `),
      this.prisma.searchKeywordDaily.groupBy({
        by: ['keywordId'],
        where: whereDay,
        _sum: { count: true, zeroCount: true },
        _max: { day: true },
        orderBy: [{ _sum: { count: 'desc' } }],
        take: limit,
      }),
      this.prisma.searchKeywordDaily.groupBy({
        by: ['keywordId'],
        where: { ...whereDay, zeroCount: { gt: 0 } },
        _sum: { count: true, zeroCount: true },
        orderBy: [{ _sum: { zeroCount: 'desc' } }],
        take: 8,
      }),
      this.prisma.searchKeywordDaily.groupBy({
        by: ['day'],
        where: whereDay,
        _sum: { count: true },
      }),
    ]);

    const ids = Array.from(new Set([...grouped.map((row) => row.keywordId), ...zeroGrouped.map((row) => row.keywordId)]));
    const keywords = ids.length
      ? await this.prisma.searchKeyword.findMany({
          where: { id: { in: ids } },
          select: { id: true, keyword: true, lastSearchedAt: true },
        })
      : [];
    const keywordMap = new Map(keywords.map((row) => [row.id, row]));

    const totals = {
      searches: totalsRows._sum.count ?? 0,
      uniqueKeywords: Number(uniqueRows[0]?.count ?? 0),
      zeroResultSearches: totalsRows._sum.zeroCount ?? 0,
    };

    const top = grouped
      .map((row, index) => {
        const meta = keywordMap.get(row.keywordId);
        const count = row._sum.count ?? 0;
        return {
          keyword: meta?.keyword ?? 'unknown',
          count,
          zeroCount: row._sum.zeroCount ?? 0,
          share: totals.searches > 0 ? Math.round((count / totals.searches) * 1000) / 10 : 0,
          lastSearchedAt: meta?.lastSearchedAt ? meta.lastSearchedAt.toISOString() : null,
          _index: index,
        };
      })
      .filter((row) => row.count > 0)
      .map(({ _index, ...row }) => row);

    return {
      range,
      totals,
      top,
      zeroResult: zeroGrouped
        .map((row) => ({
          keyword: keywordMap.get(row.keywordId)?.keyword ?? 'unknown',
          count: row._sum.zeroCount ?? 0,
          searches: row._sum.count ?? 0,
        }))
        .filter((row) => row.count > 0),
      trend: this.buildTrend(trendRows, start, days),
      generatedAt: new Date().toISOString(),
    };
  }

  private toRanked(
    row: { keyword: string; searchCount: number; zeroResultCount: number; lastSearchedAt: Date },
    _index: number,
    totalSearches: number,
  ): RankedKeyword {
    return {
      keyword: row.keyword,
      count: row.searchCount,
      zeroCount: row.zeroResultCount,
      share: totalSearches > 0 ? Math.round((row.searchCount / totalSearches) * 1000) / 10 : 0,
      lastSearchedAt: row.lastSearchedAt ? row.lastSearchedAt.toISOString() : null,
    };
  }

  private buildTrend(
    rows: { day: Date; _sum: { count: number | null } }[],
    start: Date,
    days: number,
  ): { date: string; count: number }[] {
    const map = new Map(rows.map((row) => [this.dayKey(row.day), row._sum.count ?? 0]));
    const trend: { date: string; count: number }[] = [];
    for (let i = 0; i < days; i += 1) {
      const date = new Date(start.getTime() + i * 86_400_000);
      const key = date.toISOString().slice(0, 10);
      trend.push({ date: key, count: map.get(key) ?? 0 });
    }
    return trend;
  }

  private dayKey(day: Date): string {
    return new Date(day).toISOString().slice(0, 10);
  }
}
