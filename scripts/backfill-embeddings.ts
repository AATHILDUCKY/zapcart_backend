/**
 * One-time / incremental embedding backfill for hybrid search.
 *
 * Usage (from backend/):
 *   npm run embeddings:backfill            # only products where embedding IS NULL
 *   npm run embeddings:backfill -- --all   # re-embed every active product
 *   npm run embeddings:backfill -- --batch=20
 */
import 'dotenv/config';
import { Prisma, PrismaClient } from '@prisma/client';
import { EmbeddingService } from '../src/embedding/embedding.service';
import { buildProductSearchText, toVectorLiteral } from '../src/embedding/product-search-text';

const prisma = new PrismaClient();
const embeddingService = new EmbeddingService();

function readBatchSize(): number {
  const arg = process.argv.find((value) => value.startsWith('--batch='));
  const parsed = arg ? Number(arg.split('=')[1]) : 20;
  return Math.min(50, Math.max(1, Number.isFinite(parsed) ? parsed : 20));
}

async function main() {
  const reembedAll = process.argv.includes('--all');
  const batchSize = readBatchSize();

  console.log(`Backfilling product embeddings (${reembedAll ? 'all products' : 'missing only'}, batch size ${batchSize})…`);
  const startedAt = Date.now();
  const ok = await embeddingService.warmUp();
  if (!ok) throw new Error('Embedding model could not be loaded. Check the model cache or network access.');

  let processed = 0;
  let batchNumber = 0;

  while (true) {
    const missingFilter = reembedAll ? Prisma.empty : Prisma.sql`AND "embedding" IS NULL`;
    const rows = await prisma.$queryRaw<{ id: string }[]>(Prisma.sql`
      SELECT "id"
      FROM "Product"
      WHERE "deletedAt" IS NULL
      ${missingFilter}
      ORDER BY "createdAt" ASC
      LIMIT ${batchSize}
    `);
    if (rows.length === 0) break;

    batchNumber += 1;
    const ids = rows.map((row) => row.id);
    const products = await prisma.product.findMany({
      where: { id: { in: ids } },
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

    const texts = products.map((product) => buildProductSearchText(product));
    const vectors = await embeddingService.embedMany(texts);

    await prisma.$transaction(
      products.map((product, index) =>
        prisma.$executeRaw(Prisma.sql`
          UPDATE "Product"
          SET "embedding" = ${toVectorLiteral(vectors[index])}::vector
          WHERE "id" = ${product.id}::uuid
        `),
      ),
    );

    processed += products.length;
    console.log(`  batch ${batchNumber}: embedded ${products.length} product(s) — total ${processed}`);
    if (reembedAll && rows.length < batchSize) break;
  }

  if (processed === 0) {
    console.log('All products already have embeddings. Use --all to re-embed everything.');
  } else {
    console.log(`Done: ${processed} product(s) embedded in ${((Date.now() - startedAt) / 1000).toFixed(1)}s.`);
  }
}

main()
  .catch((error) => {
    console.error('Embedding backfill failed:', error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
