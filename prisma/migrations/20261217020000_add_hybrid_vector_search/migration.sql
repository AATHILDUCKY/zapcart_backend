-- Hybrid search: pgvector semantic embeddings + full-text keyword index
CREATE EXTENSION IF NOT EXISTS vector;

-- 384-dimensional sentence embedding from Xenova/all-MiniLM-L6-v2 (nullable for existing rows)
ALTER TABLE "Product" ADD COLUMN IF NOT EXISTS "embedding" vector(384);

-- Approximate nearest-neighbour index using cosine distance
CREATE INDEX IF NOT EXISTS products_embedding_hnsw_idx
  ON "Product" USING hnsw ("embedding" vector_cosine_ops)
  WITH (m = 16, ef_construction = 64);

-- array_to_string() is STABLE in PostgreSQL, so wrap it in an IMMUTABLE helper for the GIN index.
CREATE OR REPLACE FUNCTION voltnest_tags_text(tags text[])
  RETURNS text
  LANGUAGE sql
  IMMUTABLE
  PARALLEL SAFE
  AS $$ SELECT array_to_string(tags, ' ') $$;

-- Full-text keyword index for exact product name / SKU / tags / short description matching
CREATE INDEX IF NOT EXISTS products_search_tsv_gin_idx
  ON "Product" USING GIN (
    to_tsvector(
      'simple',
      coalesce("name", '') || ' ' ||
      coalesce("sku", '') || ' ' ||
      coalesce("shortDescription", '') || ' ' ||
      coalesce(voltnest_tags_text("tags"), '')
    )
  );
