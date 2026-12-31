ALTER TABLE "item_catalog" ALTER COLUMN "catalog_item_id" SET NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "item_catalog_catalog_item_vendor_idx" ON "item_catalog" USING btree ("catalog_item_id","vendor");--> statement-breakpoint
ALTER TABLE "item_catalog" DROP COLUMN IF EXISTS "display_name";--> statement-breakpoint
ALTER TABLE "item_catalog" DROP COLUMN IF EXISTS "price_mxn_cents";--> statement-breakpoint
ALTER TABLE "item_catalog" DROP COLUMN IF EXISTS "active";