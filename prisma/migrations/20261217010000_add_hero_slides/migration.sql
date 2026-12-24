-- Add editable home page hero slides (transparent PNG product showcase)
CREATE TABLE "HeroSlide" (
    "id" UUID NOT NULL,
    "eyebrow" TEXT NOT NULL DEFAULT 'New season drop',
    "headline" TEXT NOT NULL,
    "subtitle" TEXT NOT NULL DEFAULT '',
    "productName" TEXT,
    "productTagline" TEXT,
    "ctaLabel" TEXT NOT NULL DEFAULT 'Shop Now',
    "ctaHref" TEXT NOT NULL DEFAULT '/products',
    "theme" TEXT NOT NULL DEFAULT 'sky',
    "imageUrl" TEXT NOT NULL,
    "imageAlt" TEXT,
    "badgeImageUrl" TEXT,
    "badgeLabel" TEXT,
    "productId" UUID,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "HeroSlide_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "HeroSlide_isActive_sortOrder_idx" ON "HeroSlide"("isActive", "sortOrder");
CREATE INDEX "HeroSlide_productId_idx" ON "HeroSlide"("productId");

ALTER TABLE "HeroSlide" ADD CONSTRAINT "HeroSlide_productId_fkey" FOREIGN KEY ("productId") REFERENCES "Product"("id") ON DELETE SET NULL ON UPDATE CASCADE;
