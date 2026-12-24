-- Home brand strip: per-brand icon key and accent colour managed from the admin app.
ALTER TABLE "Brand"
  ADD COLUMN "iconKey" TEXT,
  ADD COLUMN "accentColor" TEXT;
