CREATE TYPE "public"."item_vendor" AS ENUM('rocketpass', 'sixoff');--> statement-breakpoint
ALTER TYPE "public"."rocketpass_item_kind" RENAME TO "item_catalog_kind";--> statement-breakpoint
ALTER TABLE "item_catalog" RENAME COLUMN "rocketpass_name" TO "vendor_item_name";--> statement-breakpoint
ALTER TABLE "item_catalog" RENAME COLUMN "price_ars" TO "vendor_cost_amount";--> statement-breakpoint
ALTER TABLE "item_catalog" RENAME COLUMN "rocketpass_available" TO "vendor_available";--> statement-breakpoint
ALTER TABLE "item_order_details" RENAME COLUMN "rocketpass_order_id" TO "vendor_order_id";--> statement-breakpoint
ALTER TABLE "item_catalog" ALTER COLUMN "vendor_cost_amount" SET DATA TYPE numeric(12, 4);--> statement-breakpoint
ALTER TABLE "item_catalog" ADD COLUMN "vendor" "item_vendor" DEFAULT 'rocketpass' NOT NULL;--> statement-breakpoint
ALTER TABLE "item_catalog" ADD COLUMN "vendor_cost_currency" text DEFAULT 'ARS' NOT NULL;--> statement-breakpoint
ALTER TABLE "item_catalog" ADD COLUMN "region_required" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "item_order_details" ADD COLUMN "vendor" "item_vendor" DEFAULT 'rocketpass' NOT NULL;
