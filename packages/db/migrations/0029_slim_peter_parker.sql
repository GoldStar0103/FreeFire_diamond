CREATE TABLE IF NOT EXISTS "catalog_items" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"canonical_key" text NOT NULL,
	"display_name" text NOT NULL,
	"kind" "item_catalog_kind" NOT NULL,
	"price_mxn_cents" integer,
	"active" boolean DEFAULT true NOT NULL,
	"active_vendor" "item_vendor" DEFAULT 'rocketpass' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "catalog_items_canonical_key_unique" UNIQUE("canonical_key")
);
--> statement-breakpoint
ALTER TABLE "item_catalog" ADD COLUMN "catalog_item_id" uuid;--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "item_catalog" ADD CONSTRAINT "item_catalog_catalog_item_id_catalog_items_id_fk" FOREIGN KEY ("catalog_item_id") REFERENCES "public"."catalog_items"("id") ON DELETE restrict ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
