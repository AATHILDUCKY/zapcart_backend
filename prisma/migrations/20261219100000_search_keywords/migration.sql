-- Search keyword analytics: ranked keyword counts with a lightweight daily rollup
-- for today / 7-day / 30-day views.

CREATE TABLE "SearchKeyword" (
  "id" UUID NOT NULL,
  "keyword" TEXT NOT NULL,
  "searchCount" INTEGER NOT NULL DEFAULT 0,
  "zeroResultCount" INTEGER NOT NULL DEFAULT 0,
  "lastSearchedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "SearchKeyword_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "SearchKeyword_keyword_key" ON "SearchKeyword"("keyword");
CREATE INDEX "SearchKeyword_searchCount_idx" ON "SearchKeyword"("searchCount");
CREATE INDEX "SearchKeyword_lastSearchedAt_idx" ON "SearchKeyword"("lastSearchedAt");

CREATE TABLE "SearchKeywordDaily" (
  "id" UUID NOT NULL,
  "keywordId" UUID NOT NULL,
  "day" DATE NOT NULL,
  "count" INTEGER NOT NULL DEFAULT 0,
  "zeroCount" INTEGER NOT NULL DEFAULT 0,
  CONSTRAINT "SearchKeywordDaily_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "SearchKeywordDaily_keywordId_day_key" ON "SearchKeywordDaily"("keywordId", "day");
CREATE INDEX "SearchKeywordDaily_day_idx" ON "SearchKeywordDaily"("day");

ALTER TABLE "SearchKeywordDaily"
  ADD CONSTRAINT "SearchKeywordDaily_keywordId_fkey"
  FOREIGN KEY ("keywordId") REFERENCES "SearchKeyword"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;
